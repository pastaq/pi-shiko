# Agent Instructions

Guidance for agents working here. `CLAUDE.md` and `GEMINI.md` are symlinks, so edit this file. Add a rule
only when it is genuinely required to work on pi-shiko. Shipping detail lives in `README.md`.

## General

pi-shiko is a pi package that reimplements the Sashiko multi-stage patch review protocol natively, published
on npm and installed with `pi install`. It never shells out to the sashiko binary. The orchestrator extension
extracts a commit diff with read-only git, runs profile stages as parallel headless `pi -p` children, then
verifies, deep-verifies contested items, and renders a severity-calibrated markdown report. TypeScript through
pi's own loader, zero runtime dependencies.

## Legal

- Only human beings can be credited in commits, so no `Co-Developed-By` or `Co-Authored-By` naming a model.
  Assisted work uses `Assisted-by: LLM` and nothing more.
- Vendored Sashiko prompt guides keep their MIT and Apache license files beside them.
- Using AI to respond to human reviewers is prohibited.

## Permissions, hard rules

- No `git commit`, `tag`, `push`, `rebase`, `reset` or staging without an explicit yes in this conversation.
  Permission from an earlier turn does not carry over.
- A review stage never mutates anything. Stage prompts forbid state-mutating git, file writes and builds, and
  that discipline is load-bearing, since stage children hold `read` and `bash` with the full local toolchain.
  An incident where a child ran `git add` and amended a commit is why this is a rule and not a suggestion.
- A test wrapper that spawns a full `pi -p` session in this repo must instruct it to touch no git state at all.
  A parent session reviewing this repo has been observed "fixing" an untracked-files finding by committing.
- Never kill, signal or restart a pi session on any host outside this review's own children, and never repair a
  blocked test by touching a running system. Report the blocker with evidence.

## Environment data never enters the tree, hard rules

Absolute, because this repository is published to GitHub and npm. Anything here is public forever and a leak
cannot be unstored, only rewritten.

- Nothing about our machines is written into this tree in code, prompts, docs, comments or commits. No box
  names, hostnames, tailscale names, account names, absolute home paths or ip addresses.
- No review output or live session capture is ever saved into the tree. A `SHIKO-REVIEW.md`, an `ACTIVITY` log,
  an `OUT` file or a recorded `pi -p` transcript of a real run is evidence for the conversation and never a
  file. A committed transcript of a real session is a leak even when it looks harmless, one nearly shipped
  here as `cmd-test.jsonl`. Scratch captures live under an ignored path, and `*.jsonl` stays in
  `.git/info/exclude`.
- Prompt fixtures are invented rather than copied. Real commit messages from private repos are not examples.

## Code guidelines

- Keep code flat, prefer early return and early continue.
- Comments are one line with no em dash, parentheses, semicolon or colon mid sentence. Keep a comment that
  carries a rule, an invariant or a reason, drop one that restates the code.
- Documentation follows the same style. Punctuation inside code spans and fenced blocks is program text and
  stays as it is.
- Never bundle `@earendil-works/pi-coding-agent`, pi supplies it and a copy creates duplicate registries.
  `dependencies` stays empty so an offline install works.
- Before writing a helper, check whether it exists. `extractJson`, `runPi`, `acquireChildSlot`, `prepareStage`
  and `renderReport` cover the common shapes.
- Match established naming. Stage files are `SYS-`, `TASK-`, `OUT-` and `ACTIVITY-` by stage name, contested
  passes are `post-verification-<n>`, and the JSON marker pair is `<<<SHIKO_JSON` and `SHIKO_JSON>>>`.

## Invariants that must not break

- Every spawn goes through the global child budget. `runPi` and `repairJson` both call `acquireChildSlot`, and
  both wake a waiter when their child exits, because a repair child that freed a slot without waking anyone
  hung the whole tool call forever.
- Nothing outlives the review. Every child is killed on cancel, on per-stage timeout and on `session_shutdown`,
  so an aborted or crashed review leaves no orphaned `pi -p` on the host.
- A contested item is never silently dropped. Failed, unparseable and repair-failed deep passes return the item
  with severity `Unverified` rather than nothing, and an unrecognized severity string falls to `Unverified`
  instead of vanishing from the report. The honest placeholder beats a clean-looking report.
- Stage children keep their sessions but store them under `<runDir>/sessions` with `--session-dir`, so a
  review never pollutes `pi -r` of the reviewed repo and thinking blocks stay replayable from the run directory.
  Repair calls are the exception, they are throwaway.
- `pi -p` hangs on an open piped stdin, so every spawn uses `stdio: ["ignore", "pipe", "pipe"]`.
- A root commit diffs against the git empty tree sha `4b825dc642cb6eb9a060e54bf8d69288fbee4904`, there is no
  parent to fall back on.
- `/shiko` stays a prompt template, not an extension command. A template expands into a normal turn so the
  tool call embeds in history with native streaming and Esc cancel, and an extension command in print mode
  trips a pi boundary bug where `turn_end` cannot resolve the persisted assistant entry id.
- Run artifacts stay out of git. Everything lands under `.shiko-review/<stamp>/`, the directory is added to
  `.git/info/exclude` of the reviewed repo, and nothing there is ever committed.
- Stage task files are unique per item. `mapWithLimit` passes the index to its callback, and a lost index makes
  every deep-verify pass collide on one `-NaN` file with last writer wins.
- Adding a language overlay means one markdown file under the profile's `languages/` plus one entry in
  `LANGUAGE_OVERLAYS`. Nothing else.

## Where things live

| Path | What |
|---|---|
| `extensions/shiko.ts` | the orchestrator, diff extraction, stage scheduling, child budget, streaming, JSON repair, verification, deep passes, report rendering |
| `prompts/profiles/generic/` | seven analysis stages, severity calibration, verification, post-verification, rust overlay |
| `prompts/profiles/linux/` | kernel stage instructions ported from Sashiko plus the vendored guides with their license files |
| `prompts/common/` | the JSON output contracts shared by every profile |
| `prompts/shiko.md` | the `/shiko` prompt template |
| `skills/shiko-review/SKILL.md` | when the model should reach for the tool and how to summarize its report |

## Commands

- There is no test suite. The gate is pi's real loader plus a live cheap review, see below.
- Loading through pi's extension loader and checking `errors` is empty proves the change parses:
  `loadExtensions([path], cwd, undefined, createExtensionRuntime())` from
  `~/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js`.
- A cheap single-stage review through `pi -p` proves the pipeline end to end:
  `timeout 900 pi -p "Call the shiko_review tool with range=HEAD cheap=true stages=goal"` against this repo,
  then read the report under `.shiko-review/`. Kill the run's children after, and never let the wrapper commit.
- Config is environment only, no config file. `SHIKO_PARALLEL` is stage concurrency, `SHIKO_MAX_CHILDREN` is the
  global child budget, `SHIKO_STAGE_TIMEOUT_MIN` is the per-stage wall clock in minutes.
- The dev install is two symlinks, `~/.pi/agent/extensions/shiko.ts` and `~/.pi/agent/prompts/shiko.md`, and
  `/reload` picks up changes to either. A `pi install` of the package is the published path.

## Verification habits

Back every claim with evidence, the report a real run wrote, pi's own source under
`~/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent`, or the reviewed repo's git state, and where
there is no evidence say so instead of asserting. A claim about the pipeline that was only read in the source
gets labeled as untested, which is how the deep-verify collision was caught while its fix stayed unproven.

Never stub the line under test. Extract the real call path and run it, since a simulated stage loop would have
passed right through both of the High findings the tool later confirmed against its own repo.

When reviewing a Linux kernel tree, stage children must not build it, this host has no kernel toolchain and a
build rewrites the tree's config. Analysis there is checkpatch, diff and reading.
