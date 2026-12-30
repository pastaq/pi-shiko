---
description: Sashiko-style multi-stage patch review with per-stage and per-phase history entries
---
Run a Sashiko multi-stage review of $1 in the current repository using the shiko_review tool.

First split the arguments above: tokens like `--profile=linux`, `--stages=goal,security`, `--cheap` and `--model=x` are options for the analyze call, not a range. Everything left after removing them is the range. If nothing is left, omit `range` and let analyze default to HEAD. Never pass a flag as `range`.

Run the pipeline in this order:

1. `action=analyze` (with `range` set to the remaining argument text if any was given, plus the options parsed above). This extracts the patch and prepares the stages, and returns the run directory and the stage list.
2. In ONE assistant turn, call `action=stage` once per stage from the returned list, all with the same `run`. pi runs those tool calls in parallel, and each stage gets its own streaming block in the chat. Do not wait for one stage call before issuing the next ones.
3. Once every stage call has finished, `action=verify` with the same `run`. This consolidates, verifies, and classifies every concern.
4. Finally `action=report` with the same `run`, then present the findings grouped by severity.

Finish the phases in order. Do not jump back to analyze once verify has started.

Options you can pass to the analyze call:

- `profile` - `generic` or `linux` for kernel review
- `stages` - comma-separated subset of analysis stages
- `cheap` - set true to combine all stages into one pass to save tokens
- `model` - a specific model for the stage subprocesses

Every stage and every phase keeps its full text in its own block. Click that block or press ctrl+o to audit the exact reasoning, session files, and verdicts.
