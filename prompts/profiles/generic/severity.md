# Severity Levels

Assign one severity (`Critical`, `High`, `Medium`, or `Low`) to every finding. Calibrate against how maintainers triage production defects in the project's own terms:
- `Critical` is reserved for catastrophic failures and genuine security vulnerabilities: exploitable memory corruption, data loss or corruption, whole-system or service-wide crashes.
- `High` means a high-confidence defect that breaks real workloads, supported platforms, or normal operation and clearly warrants immediate maintainer attention.
- `Medium` is a real, non-negligible bug with contained impact or uncommon or cold trigger conditions.
- `Low` covers minor non-production issues, improbable edge cases, debug-only paths, tooling and test bugs, and concrete minor maintainability defects.

## Calibrating the level (reason before you label)

Evaluate all three dimensions and state them at the start of the severity explanation:
1. Consequences: what actually breaks, both immediately and downstream (leaks, corruption, crashes reached later).
2. Actor and boundary: who can reach the defect (untrusted input, remote peer, ordinary user, admin-only or debug-only path) and whether a real privilege boundary is crossed.
3. Likelihood: the concrete triggering paths and preconditions. A bug reachable only through an exotic or already-privileged path is not automatically High or Critical.

Assign `High` or `Critical` only when concrete code establishes realistic triggerability and impact. Downgrade privileged-only, rare error-path, or build/configuration-only issues to `Medium` or `Low` accordingly. Do not inherit an analysis stage's worst-case severity claim unchecked, and do not deflate a real bug because another finding is bigger. Preserve all distinct function names, file paths, line numbers when known, triggering entry points, racing resources, and consequences.

Set "preexisting": false whenever the patch introduces the bug or newly exposes, triggers, or makes reachable a latent defect that could not be triggered before the patch. Set "preexisting": true when the bug already existed at the Baseline SHA and was already triggerable before the patch, even if it lives in the same function or cleanup path the patch modifies. If a candidate's primary bug location is outside the files or hunks the diff modified, inspect the Baseline SHA with tools before claiming false, and set true unless you cite the newly added diff line that first exposes or triggers the defect.
