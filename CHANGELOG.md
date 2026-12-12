# Changelog

## 0.1.0-rc.5

- Recover newly saved segments from a separate copy in IndexedDB when a primary file disappears or fails verification.
- Recheck the length, SHA-256 and host validation before reuse. Read older records with their original files.
- Allow storage for both copies. Site data removal and loss of both copies can still require a full export.
- Cover lost files, corrupt copies, validation and legacy records in the recovery tests.

## 0.1.0-rc.4

- Walk through a four-second export, a browser restart and the expected frame counts.
- Provide separate package file and registry installation paths, with commands for PowerShell and Unix shells.
- Explain when a missing checkpoint requires rendering again and when a temporary read failure should be retried.
- Add five source regression tests for interrupted work, lost or damaged files and temporary validator errors. The SDK runtime and browser example code are unchanged from RC3.

## 0.1.0-rc.3

Initial public prerelease candidate.

- Save and validate completed browser-rendered segments for local recovery.
- Inspect matching checkpoints and rebuild only missing or incompatible work.
- Use the optional H.264/AAC MP4 adapter with pinned peer packages or supply your own renderer and assembler.
- Includes a synthetic browser example, integration guide, and documented support limits.
