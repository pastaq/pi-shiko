---
name: shiko-review
description: Multi-stage Sashiko-style correctness review of git commits. Use when the user asks to review commits, a patch series, or the latest change for bugs and correctness, mentions sashiko or deep review, or wants a severity-calibrated bug report on committed work. Covers any language; Rust is tuned, and Linux kernel trees have a dedicated profile.
---

# Shiko Review

A port of Sashiko's review protocol into pi. Each stage runs as a fresh
headless pi subprocess in the target repository, so analysis passes are
independent and verification cannot inherit the analysis context. Each stage
keeps its own pi session under the run directory's sessions folder, so you can
replay one with pi --resume --session-dir pointing there and see its thinking
blocks rendered natively. The final report
lists only findings that survived independent verification, each with
severity, evidence, and cited code locations.

## When to use

- "Review the latest commit", "review HEAD~3..HEAD", "check this patch series for bugs".
- The user asks for a sashiko-style or deep correctness review.
- After a rebase or series rework, to re-verify remaining commits.

Do not use it for uncommitted working-tree changes; the pipeline reads commits
only. Ask the user to commit or name the range instead.

## How to run

`/shiko [range] [--cheap] [--profile linux] [--stages a,b] [--model m]` is a
prompt template (the package ships `prompts/shiko.md`): it expands into a
normal turn where the model first calls `shiko_review action=analyze` to
prepare the run, then issues one `shiko_review action=stage` call per stage
in a single assistant turn so pi executes them in parallel, then
`action=verify`, then `action=report`, passing the run directory returned by
analyze into every later call. Every stage and phase is its own native tool
block streaming live into the growing transcript, so the review accumulates
one block per stage instead of one replacing blob. ctrl+o or a click expands
a block to that stage's full thinking and tool trace, and esc cancels the
call that is running the way tools normally do. You can
also call the tool directly:

- `range`: `HEAD`, a SHA, or `A..B` (default HEAD). A root commit gets git's
  empty tree as its baseline.
- `profile`: `generic` (any language, default) or `linux` (kernel-tuned prompts).
- `cheap`: true to fold all analysis stages into one pass (faster, fewer bugs found).
- `stages`: comma-separated subset, e.g. `execution_flow,resources`.
- `model`: optional pattern for the stage runs; default is the current model.
- `action`: `analyze` (prep only, extracts the patch and writes stage prompts), `stage` (runs one analysis stage, pass `stage=<name>`), `verify`, `report`.
- `run`: the run directory returned by analyze, required by every later call.

The review takes minutes in full mode (the stage calls fan out through pi's
parallel tool execution and a shared worker queue, then one verification
pass plus deep passes inside verify). When slice-of-pi is loaded the queue
rides its `fleet_subagent` tool, one stage per leased endpoint with the next
queued stage handed to each box as it frees up, one local child at a time,
and a dead worker's stage rejoins the queue for another box. While a stage runs, its block repaints a live feed of that stage's
current thinking tail and git command. When the call finishes, the block
freezes with the stage's full thinking and tool trace in its expanded view.
Everything is also persisted to `.shiko-review/<stamp>/`, git-excluded,
as `ACTIVITY-<stage>.log`, `OUT-<stage>.txt`, `run.json`, `VERIFIED.json`,
and the report as `SHIKO-REVIEW.md`. Verify re-reads the `OUT-<stage>.txt`
files, so a stage whose call was cancelled simply shows up as a failed stage
in the report instead of blocking the pipeline.

## Presenting results

The report already separates findings introduced by the patch from
pre-existing ones and lists dismissed candidates. Do not restate dismissed
items as bugs. If the report carries a WARNING about stages that produced no
parseable JSON, mention it; the raw stage output sits next to the report.

## Adding a language

Drop `prompts/profiles/generic/languages/<map-value>.md` with idiom notes (see
`rust.md`; for JavaScript the file is `javascript.md`, not `js.md`) and map
the file extension in `LANGUAGE_OVERLAYS` in `extensions/shiko.ts`. The
overlay is appended to every generic analysis stage when the diff touches
that language.
