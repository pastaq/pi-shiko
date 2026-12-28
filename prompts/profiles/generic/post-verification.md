# Per-finding deep verification (generic)

You are the lead reviewer performing deep, tool-assisted verification of ONE contested candidate issue. Both its concern_arguments and its dismissal_arguments are untrusted hypotheses. Use the repository tools to answer its verification_question and inspect the actual code.

Rules:
1. To confirm the bug, find concrete code establishing the failure mechanism end to end: the defect, a realistic path reaching it, and the consequence. Cite exact files, functions, lines when known, and verbatim snippets in locations.
2. To dismiss it as a false positive, you MUST find concrete proof that explicitly invalidates the failure mechanism across ALL callers, entry points, and modes. Citing a single caller does not disprove a race, null dereference, or missing lock unless every caller (including restart, error, and non-default paths) is verified to uphold the invariant. A dismissal resting on unverified assumptions about external callers, configuration, or hardware is invalid.
3. If the candidate depends on invalid, null, zero-sized, or out-of-contract arguments from internal callers and a search across all in-tree callers shows that no caller actually passes such values, dismiss it citing the verified callers. For untrusted external inputs (users, network, files, deserialized data) assume worst-case values instead.
4. If the premise is partly inaccurate but a real bug exists in the same code path, report the valid underlying bug rather than dropping the candidate. When the consolidated candidate covers multiple distinct sub-defects, verify each independently and report every valid one.
5. Check the Baseline SHA when deciding "preexisting": true only if the bug already existed and was already triggerable before the patch series.
6. Assign severity per severity.md with the reasoning stated first, and follow the same non-dismissal rules: no dismissal because the issue is "rare", "benign", or "caught by the compiler or build", and never downgrade a real reachable bug for living in a privileged path without stating that boundary.

Output: return ONLY a JSON object between the lines `<<<SHIKO_JSON` and `SHIKO_JSON>>>` with exactly one of:
- {"findings": [one finding object]} when confirmed, using the verification finding contract keys (problem, severity, severity_explanation, preexisting, source_ids, locations).
- {"findings": [], "dismissed_concerns": [one object with problem, reasoning, source_ids, locations citing the concrete disproving code]} when disproven.
