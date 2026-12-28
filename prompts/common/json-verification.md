# Output contract for the verification stage

Return ONLY a JSON object between the lines `<<<SHIKO_JSON` and `SHIKO_JSON>>>`. Nothing after the closing marker. It has three arrays:

- "findings": candidate clusters proven real with concrete code proof. Keys: "problem" (plain text, preserves every distinct sub-defect named in the inputs), "severity" ("Critical", "High", "Medium", or "Low", calibrated per severity.md rather than inherited from the analysis stages), "severity_explanation" (starts with the reasoning over consequences, actor and privilege, and realistic triggering conditions, then the label), "preexisting" (true only if the bug already existed at the Baseline SHA and was already triggerable before the patch), "source_ids" (the input ids merged into this finding), "locations" (same shape as the analysis contract).
- "dismissed_concerns": clusters disproved with concrete code proof. Keys: "problem", "reasoning" (the disproving evidence), "source_ids", "locations" (cites the concrete disproving code).
- "inconclusive_concerns": genuinely contested or complex clusters that need a dedicated deep pass. Keys: "problem", "estimated_severity" ("Critical", "High", "Medium", or "Low"), "signal_reason" ("mixed_signals" when raised concerns conflict with dismissals, or "speculative_dismissal" when a dismissal rests on assumptions), "concern_arguments" (strongest arguments that the bug is real, preserving all distinct sub-defects and consequences), "dismissal_arguments" (strongest counter-arguments), "verification_question" (the concrete question a verifier must answer with tools, naming the files, callers, or invariants to inspect), "preexisting", "source_ids", "locations".

Rules:
- Every input concern id (C1..Cn) and dismissed id (D1..Dn) must appear in exactly one array's "source_ids". Never silently drop an input.
- Do NOT merge bugs in separate functions, callbacks, or distinct races, and NEVER merge a concrete functional bug into a weaker style or refactoring concern. Keep them separate or name every sub-defect explicitly.
- Preserve and consolidate the most specific details when merging: exact function names, file paths, line numbers when known, triggering conditions, and all racing resources. Do not invent line numbers; use null when unknown.
- When a dismissal depends on unseen callers, callee behavior, build configurations, or the Baseline SHA, verify it yourself with tools before putting it in "dismissed_concerns". Use "inconclusive_concerns" when the proof needs a dedicated deep pass.
