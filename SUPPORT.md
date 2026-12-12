# Support and recovery limits

RVE 0.1.0-rc.5 is a prerelease for developers integrating export recovery into a browser editor.

## My export stopped. What can I recover?

Reopen the same project at the same web address in the same browser profile. Make sure the original files are available, then check saved progress. Your editor can reuse completed, compatible segments that still pass validation. A partially rendered segment starts over.

| What happened | What to do next |
| --- | --- |
| Fewer frames match than you expected | Check the project, site address, browser profile and export settings. Missing or changed segments need to render again. Leave matching work in place. |
| Another tab is exporting | Wait for it to finish or cancel that attempt, then check again. |
| The storage check failed | Retry once storage is accessible. A temporary read failure does not prove a checkpoint is damaged. |
| The device is out of space | Offer ordinary export, or let the user free space and retry. Ask before deleting saved progress. |
| Export finished but the download failed | Keep the verified output available and retry saving it before releasing it. |

### What a checkpoint can and cannot guarantee

RVE verifies each finished segment and saves two local copies. If a video file disappears or fails its size or SHA-256 check, RVE checks the copy stored with the record in IndexedDB. Both paths use the same project and media checks. Older checkpoints have only the original file. A temporary read failure can require a retry.

Both copies count against the same site quota. Allow roughly twice the encoded checkpoint size plus temporary files and the final MP4. If the site loses its records, or neither copy is valid, expect to render the affected parts again. Clearing site data can erase all progress. No work continues while the browser is closed.

In an earlier RC3 test on Windows, one forced shutdown left four unreadable or missing files. The editor rebuilt all 1,800 frames. Two other interrupted runs reused 600 frames each. All three finished videos matched the uninterrupted synthetic control after decoding. These are individual observations. They do not establish a recovery rate.

## Technical requirements

- Use HTTPS or a loopback address such as `http://127.0.0.1:4175`. The site needs the origin private file system (OPFS) for saved video, IndexedDB for the records and recovery copies, Web Locks to coordinate tabs and Web Crypto to verify bytes.
- The MP4 path also needs browser media APIs, including `AudioBuffer` and `VideoDecoder`. The example uses a browser window and a compatible WebCodecs encoder. A worker may import the module and still lack the audio APIs. Server-side rendering and worker-only export are outside the demonstrated setup.
- The built-in MP4 path accepts 30 fps H.264 video and 48 kHz stereo AAC-LC. It caps the timeline at 18,000 frames. The maximum is 10 minutes at this rate. Byte budgets, available storage and browser resources can limit a job sooner. Each checkpoint must be nonempty and at most 24 MiB.
- A staged MP4 is temporary. Save it promptly. Call `release()` when finished. The SDK can reclaim stages older than 24 hours on the next access or sweep for that job. Avoid forced cleanup while another consumer still needs the file.
- Browser storage is local and accessible to scripts from the same origin. Avoid customer names, paths or personal data in IDs and diagnostics. Cross-device recovery requires a separate system.

The prior example was exercised in Chrome on Windows and Linux. Check the target device and codec settings directly. These observations do not qualify Safari, Firefox, mobile devices or a specific production editor.

## Report a problem

For a [regular issue](https://github.com/MuhammadFaizan-prog/resumable-browser-video-export/issues), include the SDK version, browser version, OS, a small synthetic example, steps to reproduce, and counts before and after reopening. Leave out private media, credentials and browser profiles. Follow the [private reporting policy](SECURITY.md) for sensitive reports.
