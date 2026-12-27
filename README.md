# pi-shiko

Multi-stage patch review inside [pi](https://github.com/badlogic/pi-mono),
ported from the review routines of
[Sashiko](https://github.com/sashiko-dev/sashiko). No sashiko binary is used;
the pipeline, stage prompts, verification protocol, and severity calibration
run entirely on pi models.

## What it does

`shiko_review` (or `/shiko HEAD~3..HEAD`) runs Sashiko's local review protocol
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
| `SHIKO_PARALLEL` | max concurrent stage subprocesses (default 3) |

## Languages

The generic profile is language-neutral. Rust gets extra review notes out of
the box (`prompts/profiles/generic/languages/rust.md`, applied when the diff
touches `.rs`). To extend to another language (python, js, cpp, typescript,
gdscript already have slots in the extension's `LANGUAGE_OVERLAYS` map), drop
an overlay markdown file with that name next to `rust.md`.

## Install

```bash
pi install ./pi-shiko        # or pi -e ./pi-shiko for a one-off trial
```

## What is not ported

Sashiko's mailing-list and forge ingestion, database, code-notes corpus,
maintainer-note selection, kernel threat-model loading, `--resume` replay,
response cache, and LKML email report templates are out of scope. The vendored
kernel prompts occasionally reference those context blocks; the stage preamble
tells each run to ignore blocks it was not given and verify with git tools
instead.

## License

Code is MIT. Vendored prompt files keep their upstream MIT license, see
`prompts/LICENSE.review-prompts` (Chris Mason / Sashiko authors); the extracted
stage instructions come from Sashiko's Apache-2.0 licensed source.
