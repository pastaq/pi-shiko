# Changelog

All notable changes to pi-shiko are documented here. The release workflow
prepends an entry per dispatch, generated from the conventional commit subjects
since the previous tag, and publishes that same tree to npm.

## [0.3.0] - 2027-01-02

### Features

- Self-heal cut and malformed stage envelopes
- Add a thinking knob for every stage child

### Bug fixes

- Never pin a fleet box the /fleet allowlist excludes
- Bound stage children by silence instead of wall clock

## [0.2.1] - 2026-12-31

### Bug fixes

- Add manifest to avoid markdown collisions

## [0.2.0] - 2026-12-31

### Features

- dispatch stages across the slice-of-pi fleet
- run each phase and stage as its own tool call

### Bug fixes

- parse equals-form flags out of the /shiko arguments

### Chores

- Fixup gitignore.

## [0.1.1] - 2026-12-28

### Chores

- describe the npm install and remove path
- Update release.yml

## [0.1.0] - 2026-12-28

### Features

- Multi-stage patch review inside pi, no sashiko binary involved, with the
  generic and linux profiles, per-stage live thinking, independent
  verification, deep passes for contested items and severity-calibrated
  reports under `.shiko-review/`.
- `/shiko` prompt template and the shiko-review skill.
