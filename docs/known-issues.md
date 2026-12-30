# Known issues (WIP)

This initial snapshot is not a release-ready build. The following review findings remain open:

- Project Team: initialization allows several sequential worker startup waits; the UI's 240-second timeout can interrupt provisioning and leave an exclusive lock behind. See `mods/project-team/main.js` and `mods/project-team/provision.py`.
- Kanban: a delivered manual team handoff can reserve a card even if the recipient cannot proceed. A safe explicit recovery flow is still needed; automatic dispatch is not a substitute.
- Router quota: per-account HTTP 429 errors can be treated as stale samples rather than entering the documented cooldown (`mods/router-quota/source.js`).
- Native Chat/TUI switching remains planned, and the latest multi-Space recovery fix has not yet been confirmed by a subsequent physical cold boot.

Local configuration, runtime databases, scratch QA artifacts, and backups are excluded from this repository.
