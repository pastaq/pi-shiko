---
description: Sashiko-style multi-stage correctness review of commits
argument-hint: "[range] [--cheap] [--profile linux] [--stages a,b] [--model m]"
---

Use the shiko_review tool to review commits in the current repository.

User request: $ARGUMENTS

Parse the request above into tool arguments:

- range: the first bare token (a commit or `A..B`); default `HEAD`
- `--cheap` → `cheap: true`
- `--profile <name>` → `profile`
- `--stages <a,b>` → `stages`
- `--model <m>` → `model`
- leave `cwd` unset so the review runs against the current repository

Call shiko_review exactly once with those arguments and let it stream to completion.
When it finishes, summarize the confirmed findings briefly, note that the full report is at
`.shiko-review/<stamp>/SHIKO-REVIEW.md`, and do not restate dismissed items as bugs.
