# Resumable Browser Video Export

**Close the browser mid-export. Reopen the project. Pick up from saved progress.**

Resumable Browser Video Export is a TypeScript SDK for teams building web-based video editors. It saves completed export segments locally, verifies which ones still match the project, and renders only what’s missing. It’s not a standalone editor: your app owns the timeline, media, and rendering.

> **Pre-release.** This repository contains the product and security documentation. The SDK is not published to npm yet.

## How it works

1. **Export.** Your editor renders a video in segments. The SDK saves completed segments and their checkpoint metadata in browser storage.
2. **Reopen.** The editor restores the same project in the same browser profile and on the same site. The SDK checks saved segments against the current export plan and skips missing, damaged, or incompatible segments.
3. **Resume.** The editor renders the remaining work and assembles the final MP4. If nothing saved is safe to reuse, the export starts fresh rather than mixing old and new output.

## What we verified

| Tested workflow | Observed result |
| --- | --- |
| Windows Chrome, real editor, forced browser close | Reused 30 of 120 frames. Decoded video and audio matched the uninterrupted export for this clip. |
| Linux Chrome, five-minute 1080p fixture, browser restart | Reused 4,500 of 9,000 frames. The finished video decoded and the audio matched the uninterrupted export. |
| Windows Chrome, failed file save | Retried the download without re-encoding. |
| Windows Chrome, same export in two tabs | The second tab could not replace the active export’s settings or clear its checkpoints while it was rendering or saving. |

These are results from specific test runs, not speed or pixel-identity guarantees. The save-retry and multi-tab checks describe the tested editor integration.

## Integration and compatibility

- **Core SDK:** plan an export, inspect recovery progress, and manage checkpoints. The core entry point does not require the optional codec dependencies.
- **Optional MP4 adapter:** tested with H.264 video at 30 fps and AAC-LC stereo audio at 48 kHz.
- **Browser requirements:** a secure origin and browser support for origin-private file storage (OPFS), IndexedDB, and Web Locks. Resume requires the same browser profile and origin, with the project and its source media still available.
- **Support scope:** this beta has verified recovery on Chrome for Windows and Linux. Safari, macOS, iOS, and other browsers are not verified for this beta.
- **Data handling:** the SDK has no built-in upload or telemetry. Checkpoints are local, can be cleared or evicted, and are not a backup.

## Security and license

See the [security policy](SECURITY.md) for the private reporting channel. Please don’t post security details in a public issue.

[MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
