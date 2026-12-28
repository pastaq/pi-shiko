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
normal turn where the model emits the `shiko_review` tool call, so the review
embeds into history as a streaming tool call and esc cancels it the way tools
normally do. You can also call the tool directly:

- `range`: `HEAD`, a SHA, or `A..B` (default HEAD). A root commit gets git's
  empty tree as its baseline.
- `profile`: `generic` (any language, default) or `linux` (kernel-tuned prompts).
- `cheap`: true to fold all analysis stages into one pass (faster, fewer bugs found).
- `stages`: comma-separated subset, e.g. `execution_flow,resources`.
- `model`: optional pattern for the stage runs; default is the current model.

The run takes minutes in full mode (profile stages in parallel, one
verification stage, one deep pass per contested item). While it runs, the tool
result shows a live feed: each stage's current thinking tail and the git
command it is running. Every stage's full thinking and tool trace is persisted
to `.shiko-review/<stamp>/ACTIVITY-<stage>.log` inside the repository, which
is git-excluded, and the report is written next to it as `SHIKO-REVIEW.md`.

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
