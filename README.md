# Resumable Browser Video Export

**Close the browser mid-export. Reopen the project. Pick up from saved progress.**

A TypeScript SDK for browser-based video editors. It saves completed export segments on-device, validates them when the project reopens, and asks the editor to render only the segments that can’t be reused.

[Getting started](#getting-started) · [How recovery works](#how-recovery-works) · [Test results](#what-we-tested) · [Security](SECURITY.md)

> [!NOTE]
> **Pre-release.** This is the public documentation repository. The SDK isn’t on npm yet, and there’s no public install command.

## Getting started

**Trying it for the first time?** If you have the private beta ZIP, start with `checkpoint-lab/README.md`. The Lab walks you through installing the exact beta, interrupting a four-second export, reopening Chrome, and downloading the finished MP4. It uses pre-encoded sample chunks: it tests recovery and delivery, not rendering speed.

**Adding it to an editor?** Use the package README included with the beta. The core entry point manages export plans and checkpoints. The optional MP4 adapter assembles H.264 video and AAC audio. Your app still owns the timeline, source media, rendering, and save UI.

## How recovery works

| Step | What happens |
| --- | --- |
| **Save** | Completed render segments and their checkpoint metadata are stored locally. |
| **Check** | On the same site and browser profile, the SDK checks what still matches. Missing, damaged, or incompatible segments aren’t reused. |
| **Resume** | The editor renders only what’s missing. The MP4 adapter assembles the output. If nothing matches, the export starts fresh. |

The browser does not keep rendering while it’s closed.

## What we tested

| Scenario | Result |
| --- | --- |
| **First-time setup** · Chrome on Linux | Fresh install, forced exit, restart: 60 of 120 frames reused. The four-second download matched the uninterrupted run’s decoded video and audio. |
| **Real editor** · Chrome on Windows | Forced exit and restart: 30 of 120 frames reused. Decoded video and audio matched for this clip. Saving again after a failed handoff didn’t require re-encoding. |
| **Five-minute fixture** · Chrome on Linux | 4,500 of 9,000 frames reused. The finished video decoded and the decoded audio matched the uninterrupted run. |

These are specific test results, not speed or pixel-identity guarantees. Safari, macOS, iOS, and other browsers are not verified for this beta.

## Requirements and limits

- Use a secure origin with OPFS, IndexedDB, and Web Locks. Resume on the same origin and browser profile, with the project and source media still available.
- The MP4 adapter was tested with H.264 at 30 fps and AAC-LC stereo at 48 kHz.
- The SDK has no built-in uploads or telemetry. Browser storage can be cleared or evicted, so checkpoints are not a backup.

## Support and license

[Report a product issue](https://github.com/MuhammadFaizan-prog/resumable-browser-video-export/issues) · [Report a vulnerability privately](SECURITY.md) · [MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
