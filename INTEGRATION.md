# Connect RVE to a video editor

RVE keeps track of finished video segments. Your editor must still load the project, draw each frame, provide audio and save the final result. Start with [the working example](examples/browser-export/README.md) and keep your existing export path available.

## 1. Decide which parts can be reused

Use `prepareFixedExportPlan` for equal frame ranges and a possible shorter last range. Use `prepareExportPlan` to choose the boundaries yourself. Keep the project ID, export ID, segment IDs, renderer, encoder and output settings stable across retries. The default IDs are `s0`, `s1` and so on. For IDs such as `scene-0`, set `segmentIdPrefix` to `"scene-"`.

A `dependencyKey` is a fingerprint of everything that can change a segment's output. It can be a precomputed string or a synchronous function receiving `id`, `startFrame` and `endFrameExclusive`. Compute any asynchronous asset hashes in advance. A file name alone cannot tell you whether the user replaced its contents.

For example, split 121 frames into ranges 0–59, 60–119 and 120. Editing only the middle range leaves 61 frames potentially reusable. If a transition crosses a boundary, include it in the fingerprints on both sides. Account for fonts, timing, effects, asset versions and render settings. Change the renderer or encoder version when its behavior changes.

## 2. Inspect before enabling Resume

For new checkpoints, RVE writes a file in the origin private file system (OPFS), verifies it, then commits an independent Blob with its metadata in one strict IndexedDB transaction. Progress is reported after the commit. The inspector and the exporter fall back to that Blob if the primary file is missing, damaged or unreadable. The same length, SHA-256 and caller validation checks apply. The inspector counts a segment as unavailable only when it cannot use either copy or another required check fails. A temporary read error can reject the operation.

Budget for two copies plus staging and final output. If quota runs out, free space or offer ordinary export. Replacing, pruning or clearing a record retires its recovery copy as well. Keep the journal and OPFS data together. Old checkpoints work with their original files and gain a recovery copy only when rendered again.

`hasCheckpointStorage()` checks for APIs. Storage permissions, quota and codec support can still change. `checkpointPresence` reports whether a record exists. Use the appropriate inspector to learn how many frames match.

| Inspection result | Suggested UI |
| --- | --- |
| `matchingFrames > 0` and `details.basis === "stored-bytes"` | “60 frames saved. We'll check the video before reuse.” |
| Positive match with a meaningful media validator | “60 frames verified for these settings. We'll check again when you resume.” |
| `changedEntries > 0` | “Some saved work no longer matches this export.” |
| `details.missingOrDamagedFiles > 0` | “Some saved parts are missing or damaged. We'll render them again.” |
| Invalid records, a rejected segment or unavailable details | “Some saved work couldn't be verified.” |

Different conditions can occur together. Use the real count, and show **Export** if zero frames match. Handle a rejected inspection promise separately from a successful check with zero matches. The exporter rechecks the bytes before consuming them.

## 3. Choose an output path

### Optional MP4 writer

Load `resumable-browser-video-export/avc-mp4` when the user checks or starts an export. Call `inspectAvcMp4Checkpoints(plan)` to inspect, then `exportAvcMp4(plan, options)` to export. See [the complete callbacks](examples/browser-export/app.ts) and [encoder](examples/browser-export/renderer.mjs).

- `renderSegment` supplies an independent, video-only AVC MP4 for each requested range. Begin with a keyframe. Keep codec configuration, dimensions and encoder settings compatible. Keep each segment within 24 MiB.
- Draw using the full timeline, then encode using a clock that starts at zero for each segment. At 30 fps the segment starting at frame 60 draws global frame 60 at local time 0 and frame 61 at 1/30 second.
- `mixAudio` supplies a single continuous 48 kHz stereo mix for the whole timeline. Include silence for gaps. Await each audio emission in order. Every 30 fps frame corresponds to 1,600 samples per channel. The last segment's `audioEndSample` gives the total presented sample count per channel. Four seconds needs 192,000 samples per channel. Decoded AAC packets can contain extra padding.
- The adapter checks structure, timing and codec configuration. Verify that your own renderer produced the intended picture and sound. In acceptance tests, decode both a fresh control and a resumed output. Equal file sizes alone prove little. Independent lossy encodes can differ.

### Custom output

Import `inspectCheckpoints` and `exportVideo` from `resumable-browser-video-export`. Provide `renderSegment`, `validateSegment`, `openAssembler` and `verifyOutput`. An assembler accepts verified segments in order, finalizes a temporary Blob and can discard its own incomplete output.

A validator returns `true` for usable media and `false` only for known-invalid media. Throw on a temporary decoder or read error. This stops the attempt and leaves the existing checkpoint available for a retry. The core planner can describe other rational frame rates. The built-in MP4 writer still requires 30 fps.

## 4. Handle each outcome

| Result | What your editor should do |
| --- | --- |
| `busy` | Wait for the other tab to release the job. |
| `unsupported` or `storage-full` | Explain the storage or capability limit and offer ordinary export. |
| `cancelled` | Return to idle and retain valid checkpoints. Do not overwrite a newer result. |
| `failed` | Use the reported stage to guide retry. Keep partial output private. |
| `completed` | Report actual reused and newly rendered frames, then offer the verified file. |

Pass an abort signal for cancellation. Handle planning errors and rejected inspection or maintenance calls as well. If the user chooses a writable file, await the write and successful close before announcing success. A download click alone does not prove delivery. Keep the temporary MP4 and its Blob URL readable while the download needs them. On failure allow retry. When finished or dismissed, call the MP4 result's `release()` and revoke any Blob URL you created.

For explicit job cleanup use `maintainCheckpoints`. Ask before clearing progress. Use `discardOutdatedCheckpoints` only with the authoritative current plan. Removing a temporary result and clearing checkpoints have different effects.

## TypeScript and packaging

The example uses TypeScript 5.9 with `strict: true`, `skipLibCheck: false` and `types: []`. In a larger app, explicitly list the ambient types you need. Direct imports of Mediabunny 1.55.3 can pull in WebCodecs declarations that conflict with DOM types. The example keeps that import in JavaScript behind [a typed boundary](examples/browser-export/renderer.d.mts). Check the JavaScript encoder by running it in the browser.

Dynamic imports defer the media code until needed. A built browser app can still include peer code and FFmpeg WebAssembly. Review the [third-party components](THIRD_PARTY_NOTICES.md) and [support limits](SUPPORT.md) before distribution.
