# Resumable Browser Video Export

**Give your video editor a Resume export button.** RVE is a JavaScript and TypeScript library for developers building video editors that run in a browser.

**[▶ Watch the RVE launch video (0:35)](https://www.youtube.com/watch?v=K8TH4x4R-1k)**

[![Watch the RVE demo on YouTube. The editor has saved 60 frames and offers to resume the export.](docs/rve-launch.png)](https://www.youtube.com/watch?v=K8TH4x4R-1k)

Imagine a four-second video split into two parts. Your editor finishes the first two seconds, then the tab closes. When the user reopens the project, RVE checks that the saved part still matches. If it does, the editor only renders the last two seconds. It then combines both parts with the full audio track to make one MP4.

**What survives a restart?** A *checkpoint* is a finished part of the video saved on the device. Rendering stops when the browser closes. The user needs the same site, browser profile, project and source files. RVE saves a second local copy in case the first file goes missing. If neither copy passes the checks, the editor renders that part again. Clearing site data can remove all progress. Keep your normal export option available.

[Try the browser demo](examples/browser-export/README.md) · [Connect your editor](INTEGRATION.md) · [Check browser support](SUPPORT.md)

## Try it with a real MP4

The [four-second demo](examples/browser-export/README.md) draws a moving shape and generates stereo audio. You can try it without bringing a video, signing in or setting up a backend.

1. Run the demo and select **Check saved progress**.
2. Select **Pause after the first saved segment** and then **Export MP4**.
3. When **Continue rendering** appears, close the tab. Reopen the same address in the same browser profile.
4. Leave the pause box clear. Select **Check saved progress**, then **Resume export**.

With the first checkpoint intact, expect **60 reused, 60 newly saved**. At 30 frames per second, that adds up to all 120 frames. Choose **Download verified MP4** and wait for the download to finish before dismissing the result.

## Install in your project

Open a terminal in the folder containing your project's `package.json`. For a scratch project, start in a new folder and run `npm init -y`. Choose **one** install route.

**Have the prerelease file?** Put the `.tgz` file in that folder and run this command. Leave the file compressed.

```sh
npm install --ignore-scripts ./resumable-browser-video-export-0.1.0-rc.5.tgz
```

**Installing from npm?** Use this command once version `0.1.0-rc.5` is available on the registry. If npm reports `E404`, check the version or use the file above.

```sh
npm install --ignore-scripts resumable-browser-video-export@0.1.0-rc.5
```

The core package works on its own. For RVE's optional MP4 writer, install these two additional packages in the same project.

```sh
npm install --ignore-scripts mediabunny@1.55.3 @mediabunny/aac-encoder@1.55.3
```

## Check your installation

Use Node.js 22 or 24 for this check. Save the following as `check-plan.mjs` in your project folder. It tells RVE how to divide the four-second video into two equal parts.

```js
import { prepareFixedExportPlan } from "resumable-browser-video-export";

const plan = prepareFixedExportPlan({
  projectId: "demo",
  exportId: "main",
  frameCount: 120,
  framesPerSegment: 60,
  dependencyKey: "storyboard-v1",
  profile: {
    renderer: "canvas-v1",
    encoder: "avc-v1",
    width: 640,
    height: 360,
    fps: { numerator: 30, denominator: 1 },
    sampleRate: 48000,
    channels: 2,
    container: "mp4",
    videoCodec: "avc",
    audioCodec: "aac",
    bitrate: 1000000,
    audioBitrate: 128000
  }
});

console.log(plan.segments.length, "segments,", plan.frameCount, "frames");
```

Run the file.

```sh
node check-plan.mjs
```

You should see `2 segments, 120 frames`. This checks the import and the timeline math. The [browser demo](examples/browser-export/README.md) does the actual rendering, saving and recovery.

## Connect your editor

| Your goal | What to use |
| --- | --- |
| Split a timeline into equal parts, with a shorter final part if needed | `prepareFixedExportPlan` |
| Set your own segment boundaries | `prepareExportPlan` |
| Use your own video assembly and verification | `inspectCheckpoints` and `exportVideo` from the core package |
| Build an H.264 video with stereo AAC audio | `inspectAvcMp4Checkpoints` and `exportAvcMp4` from `resumable-browser-video-export/avc-mp4` |

1. **Identify the work.** Keep project and export IDs stable. Change a segment's `dependencyKey` whenever its pixels could change. For example, replacing a photo under the same filename still changes the input. Include transitions that affect neighboring segments.
2. **Check before offering Resume.** Show the matching frame count. RVE checks those frames again during export. The count measures saved work, not time saved.
3. **Render and deliver.** Your app draws the frames. For the MP4 writer it also supplies a continuous audio mix. Keep the finished file available until delivery succeeds or the user dismisses it, then call `release()`.

See the [integration guide](INTEGRATION.md) for code paths, timeline clocks, validation, TypeScript setup and retry behavior.

## Will it work in my app?

- Budget space for two copies of each saved video segment, plus the final MP4 and temporary files. Both copies share the same site storage quota.
- Use HTTPS or a local development server. The browser needs writable site storage and compatible media APIs. The demo uses a browser window.
- The built-in MP4 writer supports H.264 at 30 fps and 48 kHz stereo AAC. Its upper limit is 18,000 frames (10 minutes at 30 fps), subject to size and device limits. Each saved part must fit within 24 MiB.
- RVE must be integrated **before** an interruption. It cannot repair a failed export from another app, transfer progress across devices or restore lost source files.
- The SDK stores checkpoints locally. Other code on the same site can access them. Use opaque IDs and ask before clearing saved work.

[Support and troubleshooting](SUPPORT.md) · [Private reports](https://github.com/MuhammadFaizan-prog/resumable-browser-video-export/security/advisories/new) · [MIT license](LICENSE) · [Optional codec notices](THIRD_PARTY_NOTICES.md)

The SDK archive contains no bundled codecs. Review the separate peer packages and their notices before distributing an assembled browser app.
